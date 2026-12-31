// The online rehearsal and the downloadable PowerPoint use the same script.
export const slides = [
  {
    art: 'fossil', seconds: 15,
    zh: {
      title: '山巅的海洋',
      subtitle: '喜马拉雅山里，为什么会有海洋化石？',
      alt: '雪山前的岩石上嵌着螺旋状的菊石化石',
      script: [
        '仔细看石头上这一圈圈的纹路。',
        '这是菊石，一种生活在海里的动物。',
        '它的化石怎么会出现在喜马拉雅山里？'
      ],
      guide: ['指向化石中心的螺旋纹。', '说出菊石的名字，点明它生活在海里。', '提出疑问，停顿两秒再翻页。']
    },
    en: {
      title: 'A sea in the sky',
      subtitle: 'Why are there marine fossils in the Himalayas?',
      alt: 'A spiral ammonite fossil in a rock below snowy peaks',
      script: [
        'Look at the spiral in this rock.',
        'It belonged to an ammonite, an animal that lived in the sea.',
        'How did its shell end up in the Himalayas?'
      ],
      guide: ['Point to the center of the spiral.', 'Name the animal and its ocean habitat.', 'Let the question hang for two seconds.']
    }
  },
  {
    art: 'ocean', seconds: 20,
    zh: {
      title: '菊石的故乡',
      subtitle: '特提斯洋曾经隔开印度和亚洲',
      alt: '一只带着螺旋外壳的菊石在古海中游动',
      script: [
        '很久以前，印度和亚洲之间隔着一片海。',
        '菊石在这片叫特提斯洋的海里游动。',
        '有些空壳沉到海底，泥沙慢慢把它们埋了起来。'
      ],
      guide: ['说出古海的名字，特提斯洋。', '让观众想象菊石在水里游动的样子。', '讲到空壳落在海底，接着说岩层。']
    },
    en: {
      title: 'The Tethys Sea',
      subtitle: 'An ocean between India and Asia',
      alt: 'An ammonite swimming in a sunlit ancient sea',
      script: [
        'An ocean called Tethys once lay between India and Asia.',
        'Ammonites swam in those waters.',
        'Some empty shells sank to the bottom, where layers of mud slowly buried them.'
      ],
      guide: ['Locate Tethys between India and Asia.', 'Invite people to picture a swimming ammonite.', 'Follow a shell to the seafloor.']
    }
  },
  {
    art: 'fold', seconds: 25,
    zh: {
      title: '弯曲的岩层',
      subtitle: '板块碰撞让海底的岩石升上高山',
      alt: '晨光照亮雪峰下弯曲的岩层',
      script: [
        '海底的泥沙逐渐变成岩石，留下了菊石的印痕。',
        '印度板块与欧亚板块相撞，挤弯并抬高了岩层。',
        '今天在山里看到的那道螺旋，就是古海洋留下的线索。'
      ],
      guide: ['从壳的印痕讲到沉积岩。', '指向弯曲的岩层，解释板块如何挤压它。', '回到开头的螺旋纹，回答最初的问题。']
    },
    en: {
      title: 'A mountain rises',
      subtitle: 'Colliding plates lifted marine rock',
      alt: 'Sunlight on folded rock layers beneath a snowy peak',
      script: [
        'The mud hardened into rock, preserving the shape of the shell.',
        'As the Indian and Eurasian plates collided, they folded and lifted the rock.',
        'The spiral we saw in the mountains is a trace of that ancient sea.'
      ],
      guide: ['Explain how the shell left an imprint.', 'Point to the folds and describe the collision.', 'Return to the spiral and answer the question.']
    }
  }
];
